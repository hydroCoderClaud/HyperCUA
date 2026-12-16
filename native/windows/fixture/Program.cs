using System.Windows.Forms;

namespace HyperCUA.Windows.Fixture;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        ApplicationConfiguration.Initialize();
        var status = new Label { Text = "Before", AccessibleName = "Result", AutoSize = true, Location = new System.Drawing.Point(12, 12) };
        var button = new Button { Text = "Press me", AccessibleName = "Press me", Location = new System.Drawing.Point(12, 48), Size = new System.Drawing.Size(120, 36) };
        var input = new TextBox { AccessibleName = "Input", Location = new System.Drawing.Point(12, 96), Width = 180 };
        button.Click += (_, _) =>
        {
            status.Text = "Invoked";
            status.AccessibleName = status.Text;
        };

        var form = new Form
        {
            Text = "HyperCUA Windows Fixture",
            Width = 360,
            Height = 180,
            ShowInTaskbar = true,
            StartPosition = FormStartPosition.CenterScreen,
        };
        form.Controls.Add(status);
        form.Controls.Add(button);
        form.Controls.Add(input);
        Application.Run(form);
    }
}
