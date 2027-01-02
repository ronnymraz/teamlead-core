// Windows only starts programs by name that are .exe files, so there a copy of this stands for each of the stand-ins.
// The text file beside it holds the program that runs the stand-in and the path of the stand-in, one per line.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;

static class Launch
{
    static int Main()
    {
        string[] lines = File.ReadAllLines(Path.ChangeExtension(Assembly.GetExecutingAssembly().Location, ".txt"));
        // The arguments are passed on as they were written, because taking them apart could change their quotes.
        string all = Environment.CommandLine;
        int end = all.StartsWith("\"") ? all.IndexOf('"', 1) + 1 : all.IndexOf(' ');
        string rest = end > 0 ? all.Substring(end) : "";
        ProcessStartInfo start = new ProcessStartInfo(lines[0], "\"" + lines[1] + "\"" + rest);
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        // Redirecting one stream makes .NET pass all three handles even without a console.
        // Inherit stdin directly so binary input and EOF reach the child, even if it never reads.
        start.RedirectStandardError = true;
        using (Process child = Process.Start(start))
        {
            child.StandardError.BaseStream.CopyTo(Console.OpenStandardError());
            child.WaitForExit();
            return child.ExitCode;
        }
    }
}
